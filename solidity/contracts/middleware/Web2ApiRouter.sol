// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

import {IInterchainSecurityModule, ISpecifiesInterchainSecurityModule} from "../interfaces/IInterchainSecurityModule.sol";
import {IMailbox} from "../interfaces/IMailbox.sol";
import {IMessageRecipient} from "../interfaces/IMessageRecipient.sol";
import {Web2ApiMessage} from "./libs/Web2ApiMessage.sol";

interface IWeb2ApiConsumer {
    function onWeb2ApiResponse(
        bytes32 requestId,
        bytes32 endpointId,
        uint16 statusCode,
        bytes calldata payload
    ) external;
}

/**
 * @title Web2ApiRouter
 * @notice Expresses outbound Web2 API writes via `Mailbox.dispatch` and inbound Web2 API
 *         reads / push webhooks via `Mailbox.process` -> `handle` + `Web2ApiIsm` (#4703).
 */
contract Web2ApiRouter is IMessageRecipient, ISpecifiesInterchainSecurityModule {
    IMailbox public immutable mailbox;
    uint32 public immutable web2Domain;
    IInterchainSecurityModule public override interchainSecurityModule;
    address public owner;

    struct PendingQuery {
        address consumer;
        bytes32 endpointId;
        bool exists;
    }

    mapping(bytes32 => PendingQuery) public pendingQueries;
    // endpointId => consumer contract receiving unsolicited Web2 push/webhook calls
    mapping(bytes32 => address) public webhookConsumers;

    event Web2WriteDispatched(
        bytes32 indexed messageId,
        address indexed caller,
        bytes32 indexed endpointId,
        Web2ApiMessage.HttpMethod method,
        string url
    );
    event Web2QueryDispatched(
        bytes32 indexed messageId,
        address indexed consumer,
        bytes32 indexed endpointId,
        string url
    );
    event Web2ResponseHandled(
        bytes32 indexed requestId,
        bytes32 indexed endpointId,
        address indexed consumer,
        uint16 statusCode
    );

    modifier onlyMailbox() {
        require(msg.sender == address(mailbox), "Web2ApiRouter: only mailbox");
        _;
    }

    modifier onlyOwner() {
        require(msg.sender == owner, "Web2ApiRouter: only owner");
        _;
    }

    constructor(
        address _mailbox,
        uint32 _web2Domain,
        address _ism
    ) {
        mailbox = IMailbox(_mailbox);
        web2Domain = _web2Domain;
        interchainSecurityModule = IInterchainSecurityModule(_ism);
        owner = msg.sender;
    }

    function setInterchainSecurityModule(address _ism) external onlyOwner {
        interchainSecurityModule = IInterchainSecurityModule(_ism);
    }

    function setWebhookConsumer(
        bytes32 _endpointId,
        address _consumer
    ) external onlyOwner {
        webhookConsumers[_endpointId] = _consumer;
    }

    function dispatchWrite(
        string calldata _url,
        Web2ApiMessage.HttpMethod _method,
        string calldata _headersJson,
        bytes calldata _payload,
        bytes32 _salt
    ) external payable returns (bytes32 messageId) {
        bytes32 epId = Web2ApiMessage.endpointId(_url);
        bytes memory body = Web2ApiMessage.encodeRequest(
            Web2ApiMessage.Request({
                method: _method,
                callbackRecipient: address(0),
                callbackGasLimit: 0,
                salt: _salt,
                url: _url,
                headersJson: _headersJson,
                payload: _payload
            })
        );
        messageId = mailbox.dispatch{value: msg.value}(web2Domain, epId, body);
        emit Web2WriteDispatched(messageId, msg.sender, epId, _method, _url);
    }

    function queryRead(
        string calldata _url,
        Web2ApiMessage.HttpMethod _method,
        string calldata _headersJson,
        bytes calldata _payload,
        uint32 _callbackGasLimit,
        bytes32 _salt
    ) external payable returns (bytes32 messageId) {
        bytes32 epId = Web2ApiMessage.endpointId(_url);
        bytes memory body = Web2ApiMessage.encodeRequest(
            Web2ApiMessage.Request({
                method: _method,
                callbackRecipient: address(this),
                callbackGasLimit: _callbackGasLimit,
                salt: _salt,
                url: _url,
                headersJson: _headersJson,
                payload: _payload
            })
        );
        messageId = mailbox.dispatch{value: msg.value}(web2Domain, epId, body);
        pendingQueries[messageId] = PendingQuery({
            consumer: msg.sender,
            endpointId: epId,
            exists: true
        });
        emit Web2QueryDispatched(messageId, msg.sender, epId, _url);
    }

    function handle(
        uint32 _origin,
        bytes32 _sender,
        bytes calldata _body
    ) external payable override onlyMailbox {
        require(_origin == web2Domain, "Web2ApiRouter: bad origin");
        Web2ApiMessage.Response memory res = Web2ApiMessage.decodeResponse(_body);

        address targetConsumer;
        if (res.requestId != bytes32(0)) {
            PendingQuery memory pq = pendingQueries[res.requestId];
            require(pq.exists && pq.endpointId == _sender, "Web2ApiRouter: bad query");
            delete pendingQueries[res.requestId];
            targetConsumer = pq.consumer;
        } else {
            targetConsumer = webhookConsumers[_sender];
            require(targetConsumer != address(0), "Web2ApiRouter: no webhook");
        }

        IWeb2ApiConsumer(targetConsumer).onWeb2ApiResponse(
            res.requestId,
            _sender,
            res.statusCode,
            res.payload
        );
        emit Web2ResponseHandled(res.requestId, _sender, targetConsumer, res.statusCode);
    }
}
