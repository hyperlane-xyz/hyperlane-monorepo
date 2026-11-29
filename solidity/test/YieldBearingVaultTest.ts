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
                    destinationChainId,
                    vault.address,
                    abi.encodeWithSelector(
                        yieldClaimHandler.handleClaim.selector,
                        owner.address,
                        vault.address
                    ),
                    0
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