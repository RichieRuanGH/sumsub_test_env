'use strict';
const { FreezeCoordinationService } = require('./freeze-coordination.service');

class FreezeCoordinationModule {
  /** @param {{fireblocks:object, store:object, onStatusSync?:Function}} config */
  static forRoot(config) {
    return { service: new FreezeCoordinationService(config) };
  }
}

module.exports = { FreezeCoordinationModule };
