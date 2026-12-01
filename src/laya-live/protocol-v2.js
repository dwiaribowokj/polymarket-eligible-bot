const UINT256_MAX = (1n << 256n) - 1n;
const V2_RESERVED_BITS_MASK = ((1n << 64n) - 1n) << 40n;
const CONDITION_HASH = /^0x[\da-f]{64}$/i;

export function isV2PositionId(tokenId) {
    if (typeof tokenId !== 'string' || !/^\d+$/.test(tokenId)) return false;
    try {
        const value = BigInt(tokenId);
        if (value <= 0n || value > UINT256_MAX) return false;
        const moduleId = value >> 248n;
        return (moduleId === 1n || moduleId === 2n || moduleId === 3n)
            && (value & V2_RESERVED_BITS_MASK) === 0n
            && (value & 0xffn) <= 1n;
    } catch { return false; }
}

export function isV2BinaryConditionId(conditionId) {
    if (typeof conditionId !== 'string' || !CONDITION_HASH.test(conditionId)) return false;
    const lower = conditionId.toLowerCase();
    if (!lower.startsWith('0x01') || !lower.endsWith('00')) return false;
    try {
        const value = BigInt(lower);
        return value > 0n && (value & V2_RESERVED_BITS_MASK) === 0n;
    } catch { return false; }
}

export function v2ConditionBytes31(conditionId) {
    if (!isV2BinaryConditionId(conditionId)) throw new Error('invalid_v2_condition_id');
    return conditionId.toLowerCase().slice(0, 64);
}

export function isV2BinaryMarket(market) {
    const tokens = market?.tokens, conditionId = market?.conditionId;
    if (!isV2BinaryConditionId(conditionId) || !Array.isArray(tokens) || tokens.length !== 2
        || !isV2PositionId(tokens[0]) || !isV2PositionId(tokens[1])) return false;
    try {
        const base = BigInt(conditionId);
        return BigInt(tokens[0]) === base && BigInt(tokens[1]) === base + 1n;
    } catch { return false; }
}
