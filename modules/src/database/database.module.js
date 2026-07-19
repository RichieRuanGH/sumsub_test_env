'use strict';
const { DatabaseService } = require('./database.service');

class DatabaseModule {
  /** @param {{connectionString?:string, pool?:import('pg').Pool}} [config] */
  static forRoot(config = {}) {
    return { service: new DatabaseService(config) };
  }
}

module.exports = { DatabaseModule };
