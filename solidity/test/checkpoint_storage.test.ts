import { expect } from "chai";
import { ethers } from "hardhat";
import { OnchainCheckpointStorage } from "../typechain-types";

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
        const wallet = ethers.Wallet.createRandom();

        // Sign the checkpoint data using packed encoding matching contract's _getSigner
        const digest = ethers.utils.solidityKeccak256(
            ["uint64", "bytes"],
            [index, data]
        );
        const signature = await wallet.signMessage(
            ethers.utils.arrayify(digest)
        );

        // Submit the checkpoint
        await contract.submitCheckpoint(index, data, signature);

        // Verify the checkpoint was stored
        const retrievedData = await contract.getCheckpoint(wallet.address, index);
        expect(retrievedData).to.deep.equal(data);

        // Verify the event was emitted
        await expect(contract.submitCheckpoint(index, data, signature))
            .to.emit(contract, "CheckpointSubmitted")
            .withArgs(index, wallet.address);
    });

    it("should reject invalid signatures", async function () {
        const index = 67890;
        const data = ethers.utils.formatBytes32String("invalid-checkpoint");
        const signature = "0x00";

        await expect(
            contract.submitCheckpoint(index, data, signature)
        ).to.be.revertedWith("ECDSA: invalid signature length");
    });
});