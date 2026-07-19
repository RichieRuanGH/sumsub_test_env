'use strict';
const { VaspDirectoryService } = require('./vasp-directory.service');

class VaspDirectoryModule {
  /** @param {{sumsub:object, database:object}} config */
  static forRoot(config) {
    return { service: new VaspDirectoryService(config) };
  }
}

module.exports = { VaspDirectoryModule };
