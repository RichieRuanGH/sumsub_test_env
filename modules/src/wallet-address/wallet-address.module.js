'use strict';
const { WalletAddressService } = require('./wallet-address.service');

class WalletAddressModule {
  /** @param {{sumsub:object}} config */
  static forRoot(config) {
    return { service: new WalletAddressService(config) };
  }
}

module.exports = { WalletAddressModule };
