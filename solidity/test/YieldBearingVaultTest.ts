describe("YieldBearingVault", () => {
    // ... existing tests ...

    describe("claimYieldOnChain", () => {
        it("should send cross-chain claim instruction", async () => {
            const vault = yieldBearingVault;
            const destinationChainId = 1234;
            
            await expect(
                vault.claimYieldOnChain(destinationChainId)
            ).to.emit(mailbox, "Dispatch")
                .withArgs(
                    chainId,
                    bytes32(uint256(address(YieldClaimHandler(address(0x123))))),
                    abi.encode(
                        IYieldClaimHandler.handleClaim.selector,
                        owner.address,
                        vault.address
                    ),
                    ""
                );
        });

        it("should reject same chain claims", async () => {
            const vault = yieldBearingVault;
            
            await expect(
                vault.claimYieldOnChain(chainId)
            ).to.be.revertedWith("Cannot claim yield on same chain");
        });
    });
});