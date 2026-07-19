'use strict';
const { ApplicantService } = require('./applicant.service');

class ApplicantModule {
  /**
   * @param {{sumsub:object, kycLevelIndividual?:string, kycLevelCompany?:string}} config
   */
  static forRoot(config) {
    return { service: new ApplicantService(config) };
  }
}

module.exports = { ApplicantModule };
