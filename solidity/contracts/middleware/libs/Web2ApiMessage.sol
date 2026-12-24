// SPDX-License-Identifier: MIT OR Apache-2.0
pragma solidity >=0.8.0;

/**
 * @title Web2ApiMessage
 * @notice Packed wire format for expressing Web2 HTTP write/read calls and responses
 *         inside Hyperlane Mailbox messages (#4703).
 */
library Web2ApiMessage {
    uint32 internal constant DEFAULT_WEB2_DOMAIN = 0x57454232; // "WEB2"

    uint8 internal constant PACKET_REQUEST = 1;
    uint8 internal constant PACKET_RESPONSE = 2;

    enum HttpMethod {
        GET,
        POST,
        PUT,
        PATCH,
        DELETE
    }

    struct Request {
        HttpMethod method;
        address callbackRecipient;
        uint32 callbackGasLimit;
        bytes32 salt;
        string url;
        string headersJson;
        bytes payload;
    }

    struct Response {
        bytes32 requestId;
        uint16 statusCode;
        uint64 attestedTimestamp;
        bytes32 responseHeadersHash;
        bytes payload;
    }

    function endpointId(string memory _url) internal pure returns (bytes32) {
        return keccak256(bytes(_url));
    }

    function encodeRequest(
        Request memory _req
    ) internal pure returns (bytes memory) {
        bytes memory urlBytes = bytes(_req.url);
        bytes memory hdrBytes = bytes(_req.headersJson);
        require(urlBytes.length > 0 && urlBytes.length <= 0xffff, "Web2Api: url len");
        require(hdrBytes.length <= 0xffff, "Web2Api: headers len");
        require(_req.payload.length <= 0xffffffff, "Web2Api: payload len");

        return
            abi.encodePacked(
                PACKET_REQUEST,
                uint8(_req.method),
                bytes20(_req.callbackRecipient),
                _req.callbackGasLimit,
                _req.salt,
                uint16(urlBytes.length),
                urlBytes,
                uint16(hdrBytes.length),
                hdrBytes,
                uint32(_req.payload.length),
                _req.payload
            );
    }

    function encodeResponse(
        Response memory _res
    ) internal pure returns (bytes memory) {
        require(_res.payload.length <= 0xffffffff, "Web2Api: payload len");
        return
            abi.encodePacked(
                PACKET_RESPONSE,
                _res.requestId,
                _res.statusCode,
                _res.attestedTimestamp,
                _res.responseHeadersHash,
                uint32(_res.payload.length),
                _res.payload
            );
    }

    function packetType(bytes calldata _body) internal pure returns (uint8) {
        require(_body.length >= 1, "Web2Api: empty body");
        return uint8(_body[0]);
    }

    function decodeResponse(
        bytes calldata _body
    ) internal pure returns (Response memory res) {
        // 1 + 32 + 2 + 8 + 32 + 4 = 79 bytes minimum header
        require(_body.length >= 79, "Web2Api: short response");
        require(uint8(_body[0]) == PACKET_RESPONSE, "Web2Api: not response");

        res.requestId = bytes32(_body[1:33]);
        res.statusCode = uint16(bytes2(_body[33:35]));
        res.attestedTimestamp = uint64(bytes8(_body[35:43]));
        res.responseHeadersHash = bytes32(_body[43:75]);
        uint32 payloadLen = uint32(bytes4(_body[75:79]));
        require(_body.length == 79 + uint256(payloadLen), "Web2Api: payload mismatch");
        res.payload = _body[79:79 + payloadLen];
    }
}
