'use strict';
const { CounterpartyProfileService } = require('./counterparty-profile.service');

class CounterpartyProfileModule {
  /** @param {{database:object}} config */
  static forRoot(config) {
    return { service: new CounterpartyProfileService(config) };
  }
}

module.exports = { CounterpartyProfileModule };
