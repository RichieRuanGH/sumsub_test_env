'use strict';
/**
 * SumsubAuthModule — Nest 风格的动态模块工厂
 * SumsubAuthModule — Nest-style dynamic module factory
 *
 * 没有真实的 Nest DI 容器,forRoot()/forEnvironments() 只是遵循 Nest 的
 * "动态模块" 命名与用法约定(参见 Nest 官方 ConfigModule.forRoot 模式),
 * 使其在真正接入 NestJS 项目时,只需在 @Module({ imports: [...] }) 中
 * 包一层适配即可,无需改动内部实现。
 *
 * There's no real Nest DI container here; forRoot()/forEnvironments() simply
 * follow Nest's "dynamic module" naming/usage convention (cf. Nest's own
 * ConfigModule.forRoot pattern), so that wiring this into an actual NestJS
 * project only needs a thin adapter inside @Module({ imports: [...] }) —
 * no change to the internals below.
 */
const { SumsubAuthService } = require('./sumsub-auth.service');

class SumsubAuthModule {
  /**
   * 单环境注册 / Single-environment registration
   * @param {{appToken:string, secretKey:string, apiUrl?:string}} config
   * @returns {{ service: SumsubAuthService }}
   */
  static forRoot(config) {
    return { service: new SumsubAuthService(config) };
  }

  /**
   * 多环境注册(如 sandbox / production 并存),按 envName 取用对应 service。
   * Multi-environment registration (e.g. sandbox / production side by side),
   * resolves the right service by envName.
   * @param {Record<string, {appToken:string, secretKey:string, apiUrl?:string}>} environments
   * @param {string} defaultEnv
   */
  static forEnvironments(environments, defaultEnv) {
    const services = {};
    for (const [key, cfg] of Object.entries(environments || {})) {
      if (cfg?.appToken && cfg?.secretKey) services[key] = new SumsubAuthService(cfg);
    }
    return {
      services,
      get(envName) {
        const svc = services[envName] || services[defaultEnv];
        if (!svc) throw new Error(`SumsubAuthModule: 环境 "${envName || defaultEnv}" 未配置 appToken/secretKey`);
        return svc;
      },
    };
  }
}

module.exports = { SumsubAuthModule };
