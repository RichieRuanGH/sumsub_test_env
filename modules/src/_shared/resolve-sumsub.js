'use strict';
/**
 * 业务模块(applicant / travel-rule / wallet-address / vasp-directory)统一通过这个函数
 * 拿到可用的 SumsubAuthService 实例,支持两种注入方式:
 * Business modules (applicant / travel-rule / wallet-address / vasp-directory) all resolve a
 * usable SumsubAuthService instance through this function, supporting two injection styles:
 *
 *   1. 单环境:直接传一个 SumsubAuthService 实例(SumsubAuthModule.forRoot().service)
 *   1. Single environment: pass a SumsubAuthService instance directly (SumsubAuthModule.forRoot().service)
 *   2. 多环境:传 SumsubAuthModule.forEnvironments() 返回的 registry(有 .get(envName) 方法)
 *   2. Multi-environment: pass the registry returned by SumsubAuthModule.forEnvironments() (has a .get(envName) method)
 *
 * 这让多个业务模块可以共享同一份已解析好的 Sumsub 凭证/环境配置,而不用各自重新解析。
 * This lets multiple business modules share the same already-resolved Sumsub credentials/environment
 * config instead of each re-resolving it independently.
 */
function resolveSumsub(sumsub, envName) {
  if (!sumsub) throw new Error('sumsub 依赖未提供 (missing sumsub dependency)');
  if (typeof sumsub.get === 'function') return sumsub.get(envName);
  return sumsub; // 已经是单个 SumsubAuthService 实例 / already a single SumsubAuthService instance
}

module.exports = { resolveSumsub };
