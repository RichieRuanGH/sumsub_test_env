'use strict';
/**
 * FireblocksAuthModule — Nest 风格的动态模块工厂,详见 sumsub-auth.module.js 顶部说明。
 * FireblocksAuthModule — Nest-style dynamic module factory, see the note atop sumsub-auth.module.js.
 */
const { FireblocksAuthService } = require('./fireblocks-auth.service');

class FireblocksAuthModule {
  /**
   * @param {{apiKey:string, privateKey?:string, privateKeyPath?:string, apiUrl?:string}} config
   * @returns {{ service: FireblocksAuthService }}
   */
  static forRoot(config) {
    return { service: new FireblocksAuthService(config) };
  }
}

module.exports = { FireblocksAuthModule };
