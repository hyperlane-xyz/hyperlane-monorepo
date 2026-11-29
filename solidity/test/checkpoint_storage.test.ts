import { expect } from "chai";
import { ethers } from "hardhat";

describe("OnchainCheckpointStorage", function () {
    let contract: OnchainCheckpointStorage;

    beforeEach(async function () {
        const OnchainCheckpointStorageFactory = await ethers.getContractFactory(
            "OnchainCheckpointStorage"
        );
        contract = await OnchainCheckpointStorageFactory.deploy();
        await contract.deployed();
    });

    it("should submit and retrieve a checkpoint", async function () {
        const index = 12345;
        const data = ethers.utils.formatBytes32String("test-checkpoint");
        const signer = ethers.Wallet.createRandom().address;

        // Sign the checkpoint data
        const digest = ethers.utils.keccak256(
            ethers.utils.defaultAbiCoder.encode(["uint64", "bytes"], [index, data])
        );
        const signature = await ethers.Wallet.createRandom().signMessage(
            ethers.utils.arrayify(digest)
        );

        // Submit the checkpoint
        await contract.submitCheckpoint(index, data, signature);

        // Verify the checkpoint was stored
        const retrievedData = await contract.getCheckpoint(index);
        expect(retrievedData).to.deep.equal(data);

        // Verify the event was emitted
        await expect(contract.submitCheckpoint(index, data, signature))
            .to.emit(contract, "CheckpointSubmitted")
            .withArgs(index, signer);
    });

    it("should reject invalid signatures", async function () {
        const index = 67890;
        const data = ethers.utils.formatBytes32String("invalid-checkpoint");
        const signature = "0x00";

        await expect(
            contract.submitCheckpoint(index, data, signature)
        ).to.be.revertedWith("Invalid signature");
    });
});