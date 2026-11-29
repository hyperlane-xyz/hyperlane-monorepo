contract YieldBearingVault is IYieldBearingVault, Ownable {
    // ... existing code ...

    function claimYieldOnChain(uint16 destinationChainId) external {
        require(destinationChainId != chainId(), "Cannot claim yield on same chain");
        
        // Use Warp Route to send claim instruction to destination chain
        IMessageDispatcher mailbox = IMessageDispatcher(
            IHyperlaneCore(core()).mailbox()
        );
        
        bytes memory payload = abi.encodeWithSelector(
            IYieldClaimHandler.handleClaim.selector,
            msg.sender,
            address(this)
        );
        
        mailbox.dispatch(
            destinationChainId,
            address(this),
            payload,
            0
        );
    }

    // ... existing code ...
}