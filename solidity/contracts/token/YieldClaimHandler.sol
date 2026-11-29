contract YieldClaimHandler {
    function handleClaim(
        address sender,
        address vault
    ) external {
        // This handler would be deployed on destination chains
        // and would execute the yield claim logic on that chain
        IYieldBearingVault(vault).claimYield();
    }
}