'use strict';
const { TravelRuleService } = require('./travel-rule.service');

class TravelRuleModule {
  /** @param {{sumsub:object, trLevelName?:string, sdkTtlSecs?:number}} config */
  static forRoot(config) {
    return { service: new TravelRuleService(config) };
  }
}

module.exports = { TravelRuleModule };
