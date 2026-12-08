contract YieldClaimHandler {
    function handle(
        uint32,
        bytes32 recipient,
        bytes memory message
    ) external {
        // Authenticate mailbox and sender
        require(msg.sender == address(IHyperlaneCore(core()).mailbox()), "Only mailbox can call");
        
        // Decode message
        (address sender, address vault) = abi.decode(message, (address, address));
        
        // Execute claim
        IYieldBearingVault(vault).claimYield();
    }
    
    function handleClaim(
        address sender,
        address vault
    ) external {
        // This handler would be deployed on destination chains
        // and would execute the yield claim logic on that chain
        IYieldBearingVault(vault).claimYield();
    }
}