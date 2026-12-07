/**
 * 预览动画的统一降速比例（传送带滚动、分拣器抓手/箭头共用同一个常数）。
 *
 * 为什么要降速：游戏原速是按"满屏几十台机器、一带几十个物品"设计的，
 * 在预览这个尺度下（一台机器可能只占几十像素）原速会糊成一片抖动。
 *
 * 1/3 是观感值。想还原游戏原速时把它改成 1。
 */
export const ANIMATION_SLOWDOWN = 1 / 3;

/**
 * 把"游戏原速的周期（秒）"换算成预览实际使用的周期。
 * 周期变长 = 变慢，所以除以 slowdown。
 * @param {number} cycleSeconds 游戏原速下一个完整循环的时长
 * @returns {number}
 */
export function slowCycle(cycleSeconds) {
    return cycleSeconds / ANIMATION_SLOWDOWN;
}
