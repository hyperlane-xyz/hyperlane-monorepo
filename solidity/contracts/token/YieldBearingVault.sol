contract YieldBearingVault is IYieldBearingVault, Ownable {
    // ... existing code ...

    function claimYieldOnChain(uint32 destinationChainId) external {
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
        
        mailbox.dispatchMessage(
            destinationChainId,
            bytes32(uint256(address(YieldClaimHandler(address(0x123))))),
            payload,
            ""
        );
    }

    // ... existing code ...
}