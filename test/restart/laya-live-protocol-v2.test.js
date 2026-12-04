import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { routerRedeemCall } from '@polymarket/client';
import { CONTRACTS } from '../../src/restart/client.js';
import { isV2PositionId, isV2BinaryConditionId, isV2BinaryMarket, v2ConditionBytes31 } from '../../src/laya-live/protocol-v2.js';
import { signedBuyOrderBounds, verifyOwnedFillReceipt, verifyAutoRedeemReceipt } from '../../src/laya-live/settlement.js';
import { persistedActionIdentity, verifyActionReceipt } from '../../src/laya-live/actions.js';

const WALLET = '0x1000000000000000000000000000000000000001';
const SIGNER = new ethers.Wallet('0x' + '11'.repeat(32));
const V2_CONDITION = '0x01c9a6d32e6e5cd3dddcaf0b9c7b183508000000000000000000000000000000';
const V2_TOKEN_0 = '808600491935801601281821088443224135630179722128822390801840314348505923584';
const V2_TOKEN_1 = '808600491935801601281821088443224135630179722128822390801840314348505923585';
const LEGACY_TOKEN = '113942114886104230994357653251887330327987431569839487889769677153714023430497';
const ZERO = ethers.constants.AddressZero;
const ZERO_HASH = ethers.constants.HashZero;

const orderTypes = { Order: [
    { name: 'salt', type: 'uint256' }, { name: 'maker', type: 'address' },
    { name: 'signer', type: 'address' }, { name: 'tokenId', type: 'uint256' },
    { name: 'makerAmount', type: 'uint256' }, { name: 'takerAmount', type: 'uint256' },
    { name: 'side', type: 'uint8' }, { name: 'signatureType', type: 'uint8' },
    { name: 'timestamp', type: 'uint256' }, { name: 'metadata', type: 'bytes32' },
    { name: 'builder', type: 'bytes32' },
] };

const exchangeIface = new ethers.utils.Interface([
    'event OrderFilled(bytes32 indexed orderHash,address indexed maker,address indexed taker,uint8 side,uint256 tokenId,uint256 makerAmountFilled,uint256 takerAmountFilled,uint256 fee,bytes32 builder,bytes32 metadata)',
]);
const erc20Iface = new ethers.utils.Interface(['event Transfer(address indexed from,address indexed to,uint256 value)']);
const erc1155Iface = new ethers.utils.Interface([
    'event TransferSingle(address indexed operator,address indexed from,address indexed to,uint256 id,uint256 value)',
]);
const bmIface = new ethers.utils.Interface([
    'event PositionRedeemed(address indexed initiator,uint256 indexed positionId,address indexed recipient,uint256 amount,uint256 payout)',
]);
const autoIface = new ethers.utils.Interface([
    'event Redemption(address indexed from,uint256 indexed positionId,uint256 payout)',
]);
const safeIface = new ethers.utils.Interface([
    'function execTransaction(address to,uint256 value,bytes data,uint8 operation,uint256 safeTxGas,uint256 baseGas,uint256 gasPrice,address gasToken,address refundReceiver,bytes signatures)',
    'event ExecutionSuccess(bytes32 txHash,uint256 payment)',
]);
const safeTypes = { SafeTx: [ ['to', 'address'], ['value', 'uint256'], ['data', 'bytes'], ['operation', 'uint8'],
    ['safeTxGas', 'uint256'], ['baseGas', 'uint256'], ['gasPrice', 'uint256'], ['gasToken', 'address'],
    ['refundReceiver', 'address'], ['nonce', 'uint256'] ].map(([name, type]) => ({ name, type })) };

function mkLog(address, iface, name, args, logIndex, txHash, blockNumber, blockHash) {
    const encoded = iface.encodeEventLog(iface.getEvent(name), args);
    return { address, topics: encoded.topics, data: encoded.data, logIndex, transactionHash: txHash, blockNumber, blockHash, removed: false };
}

test('protocol-v2 classifies V2/V3 binary markets and rejects legacy CTF tokens', () => {
    assert.equal(isV2PositionId(V2_TOKEN_0), true);
    assert.equal(isV2PositionId(V2_TOKEN_1), true);
    assert.equal(isV2PositionId(LEGACY_TOKEN), false);
    assert.equal(isV2PositionId('1'), false);
    assert.equal(isV2PositionId('101'), false);
    assert.equal(isV2PositionId('100001'), false);
    assert.equal(isV2BinaryConditionId(V2_CONDITION), true);
    assert.equal(v2ConditionBytes31(V2_CONDITION), V2_CONDITION.slice(0, 64));
    assert.equal(isV2BinaryMarket({ conditionId: V2_CONDITION, tokens: [V2_TOKEN_0, V2_TOKEN_1] }), true);
    assert.equal(isV2BinaryMarket({ conditionId: V2_CONDITION, tokens: [V2_TOKEN_1, V2_TOKEN_0] }), false);
});

test('signedBuyOrderBounds, verifyOwnedFillReceipt, and verifyAutoRedeemReceipt verify Protocol V3 exchangeV3 + positionManager + binaryModule', () => {
    const signed = {
        salt: '7916401399490815', maker: WALLET, signer: SIGNER.address, tokenId: V2_TOKEN_1,
        makerAmount: '3700000', takerAmount: '5000000', side: 'BUY', signatureType: 2,
        timestamp: '1796153011208', metadata: ZERO_HASH, builder: ZERO_HASH, orderType: 'FAK',
    };
    const orderId = ethers.utils._TypedDataEncoder.hash({
        name: 'Polymarket CTF Exchange', version: '3', chainId: 137, verifyingContract: CONTRACTS.exchangeV3,
    }, orderTypes, {
        salt: BigInt(signed.salt), maker: signed.maker, signer: signed.signer, tokenId: BigInt(signed.tokenId),
        makerAmount: BigInt(signed.makerAmount), takerAmount: BigInt(signed.takerAmount), side: 0,
        signatureType: BigInt(signed.signatureType), timestamp: BigInt(signed.timestamp),
        metadata: signed.metadata, builder: signed.builder,
    }).toLowerCase();

    const order = {
        orderId, index: 1, tokenId: V2_TOKEN_1, side: 'BUY', kind: 'taker',
        shares: 5, price: 0.74, cost: 3.7981, settled: 0, filled: 0, status: 'accepted',
        signed, transactions: ['0x' + 'aa'.repeat(32)],
    };
    assert.deepEqual(signedBuyOrderBounds(order, WALLET), { makerAmount: 3700000n, takerAmount: 5000000n });

    const fillHash = '0x' + 'aa'.repeat(32);
    const blockHash = '0x' + 'bb'.repeat(32);
    const position = {
        market: { conditionId: V2_CONDITION, tokens: [V2_TOKEN_0, V2_TOKEN_1], negRisk: false },
        holdings: [0, 0], entryCost: 0, fees: 0, receipts: {}, actions: [], orders: [order],
    };
    const fillReceipt = {
        transactionHash: fillHash, blockHash, blockNumber: 100, confirmations: 5, status: 1,
        logs: [
            mkLog(CONTRACTS.collateralToken, erc20Iface, 'Transfer', [WALLET, CONTRACTS.exchangeV3, 3755489], 1, fillHash, 100, blockHash),
            mkLog(CONTRACTS.positionManager, erc1155Iface, 'TransferSingle', [CONTRACTS.exchangeV3, CONTRACTS.exchangeV3, WALLET, V2_TOKEN_1, 5285713], 2, fillHash, 100, blockHash),
            mkLog(CONTRACTS.exchangeV3, exchangeIface, 'OrderFilled', [orderId, WALLET, CONTRACTS.exchangeV3, 0, V2_TOKEN_1, 3699999, 5285713, 55490, ZERO_HASH, ZERO_HASH], 3, fillHash, 100, blockHash),
        ],
    };
    const fillProof = verifyOwnedFillReceipt({ position, wallet: WALLET, block: 110, receipt: fillReceipt, ownedTradeHashes: [fillHash], entryCap: 5 });
    assert.ok(fillProof);
    assert.equal(fillProof.cash, -3.755489);
    assert.deepEqual(fillProof.holdings, [0, 5.285713]);
    assert.equal(fillProof.fees, 0.05549);

    // Reject if emitted by legacy standardExchange instead of exchangeV3
    const wrongExchangeReceipt = { ...fillReceipt, logs: [fillReceipt.logs[0], fillReceipt.logs[1], { ...fillReceipt.logs[2], address: CONTRACTS.standardExchange }] };
    assert.equal(verifyOwnedFillReceipt({ position, wallet: WALLET, block: 110, receipt: wrongExchangeReceipt, ownedTradeHashes: [fillHash], entryCap: 5 }), null);

    // Auto-redeem proof on V3 binaryModule + positionManager + autoRedeemOperator
    position.holdings = [0, 5.285713];
    order.settled = 5.285713;
    position.receipts[fillHash] = { kind: 'fill', hash: fillHash };
    const redeemHash = '0x' + 'cc'.repeat(32);
    const redeemReceipt = {
        transactionHash: redeemHash, blockHash, blockNumber: 105, confirmations: 5, status: 1,
        logs: [
            mkLog(CONTRACTS.positionManager, erc1155Iface, 'TransferSingle', [CONTRACTS.autoRedeemOperator, WALLET, CONTRACTS.binaryModule, V2_TOKEN_1, 5285713], 10, redeemHash, 105, blockHash),
            mkLog(CONTRACTS.collateralToken, erc20Iface, 'Transfer', [ZERO, CONTRACTS.autoRedeemOperator, 5285713], 11, redeemHash, 105, blockHash),
            mkLog(CONTRACTS.positionManager, erc1155Iface, 'TransferSingle', [CONTRACTS.binaryModule, CONTRACTS.binaryModule, ZERO, V2_TOKEN_1, 5285713], 12, redeemHash, 105, blockHash),
            mkLog(CONTRACTS.binaryModule, bmIface, 'PositionRedeemed', [CONTRACTS.autoRedeemOperator, V2_TOKEN_1, CONTRACTS.autoRedeemOperator, 5285713, 5285713], 13, redeemHash, 105, blockHash),
            mkLog(CONTRACTS.collateralToken, erc20Iface, 'Transfer', [CONTRACTS.autoRedeemOperator, WALLET, 5285713], 14, redeemHash, 105, blockHash),
            mkLog(CONTRACTS.autoRedeemOperator, autoIface, 'Redemption', [WALLET, V2_TOKEN_1, 5285713], 15, redeemHash, 105, blockHash),
        ],
    };
    const redeemProof = verifyAutoRedeemReceipt({ position, wallet: WALLET, block: 110, payout: [0, 1], receipt: redeemReceipt });
    assert.ok(redeemProof);
    assert.equal(redeemProof.cash, 5.285713);
    assert.deepEqual(redeemProof.holdings, [0, -5.285713]);
});

test('persistedActionIdentity and verifyActionReceipt verify Protocol V3 protocolV2Router manual redeem on losing shares', async () => {
    const position = {
        market: { conditionId: V2_CONDITION, tokens: [V2_TOKEN_0, V2_TOKEN_1], negRisk: false },
        holdings: [0, 5], payout: [1, 0], receipts: {}, actions: [],
    };
    const call = routerRedeemCall(CONTRACTS.protocolV2Router, V2_CONDITION, 1, 5000000n);
    const safeNonce = '42';
    const message = { to: call.to, value: 0, data: call.data, operation: 0, safeTxGas: 0, baseGas: 0, gasPrice: 0, gasToken: ZERO, refundReceiver: ZERO, nonce: safeNonce };
    const safeHash = ethers.utils._TypedDataEncoder.hash({ chainId: 137, verifyingContract: WALLET }, safeTypes, message);
    const sig = ethers.utils.splitSignature(await SIGNER.signMessage(ethers.utils.arrayify(safeHash)));
    const signature = ethers.utils.hexConcat([sig.r, sig.s, ethers.utils.hexlify(sig.v + 4)]);
    const data = safeIface.encodeFunctionData('execTransaction', [call.to, 0, call.data, 0, 0, 0, 0, ZERO, ZERO, signature]);
    const raw = await SIGNER.signTransaction({ to: WALLET, data, value: 0, chainId: 137, type: 2, nonce: 1, gasLimit: 300000, maxFeePerGas: ethers.utils.parseUnits('50', 'gwei'), maxPriorityFeePerGas: ethers.utils.parseUnits('30', 'gwei') });
    const hash = ethers.utils.keccak256(raw);
    const action = { kind: 'redeem', amount: 0, outcomeIndex: 1, redeemShares: 5, hash, raw, safeNonce, polUsd: 0.1, createdAt: 1000 };

    const identity = persistedActionIdentity({ position, wallet: WALLET, action });
    assert.ok(identity);
    assert.equal(identity.safeHash, safeHash.toLowerCase());

    const blockHash = '0x' + 'dd'.repeat(32);
    const receipt = {
        transactionHash: hash, blockHash, blockNumber: 120, confirmations: 3, status: 1,
        to: WALLET, from: SIGNER.address, gasUsed: ethers.BigNumber.from(150000), effectiveGasPrice: ethers.utils.parseUnits('40', 'gwei'),
        logs: [
            mkLog(CONTRACTS.positionManager, erc1155Iface, 'TransferSingle', [CONTRACTS.protocolV2Router, WALLET, CONTRACTS.binaryModule, V2_TOKEN_1, 5000000], 1, hash, 120, blockHash),
            mkLog(WALLET, safeIface, 'ExecutionSuccess', [safeHash, 0], 2, hash, 120, blockHash),
        ],
    };
    const proof = verifyActionReceipt({ position, wallet: WALLET, block: 125, action, receipt });
    assert.ok(proof);
    assert.equal(proof.status, 'confirmed');
    assert.equal(proof.cash, 0);
    assert.deepEqual(proof.holdings, [0, -5]);

    // Polygon outer revert (status: 0) emits native MRC20 LogFeeTransfer from signer
    const feeContract = '0x0000000000000000000000000000000000001010';
    const validator = '0x2000000000000000000000000000000000000002';
    const nativeIface = new ethers.utils.Interface([
        'event LogFeeTransfer(address indexed token,address indexed from,address indexed to,uint256 amount,uint256 input1,uint256 input2,uint256 output1,uint256 output2)',
    ]);
    const revertedReceipt = {
        ...receipt, status: 0,
        logs: [mkLog(feeContract, nativeIface, 'LogFeeTransfer', [feeContract, SIGNER.address, validator, 1000, 5000, 2000, 4000, 3000], 1, hash, 120, blockHash)],
    };
    const revertProof = verifyActionReceipt({ position, wallet: WALLET, block: 125, action, receipt: revertedReceipt });
    assert.ok(revertProof);
    assert.equal(revertProof.status, 'failed');
    assert.equal(revertProof.cash, 0);
    assert.deepEqual(revertProof.holdings, [0, 0]);
    assert.ok(revertProof.gas > 0);

    // Reject outer revert with extra non-fee log
    const badRevertReceipt = {
        ...revertedReceipt,
        logs: [...revertedReceipt.logs, mkLog(WALLET, safeIface, 'ExecutionSuccess', [safeHash, 0], 2, hash, 120, blockHash)],
    };
    assert.equal(verifyActionReceipt({ position, wallet: WALLET, block: 125, action, receipt: badRevertReceipt }), null);
});
