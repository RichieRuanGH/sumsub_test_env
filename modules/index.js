'use strict';
const { SumsubAuthModule, SumsubAuthService } = require('./src/sumsub-auth');
const { FireblocksAuthModule, FireblocksAuthService } = require('./src/fireblocks-auth');
const { DatabaseModule, DatabaseService } = require('./src/database');
const { ApplicantModule, ApplicantService } = require('./src/applicant');
const { TravelRuleModule, TravelRuleService } = require('./src/travel-rule');
const { WalletAddressModule, WalletAddressService } = require('./src/wallet-address');
const { CounterpartyProfileModule, CounterpartyProfileService } = require('./src/counterparty-profile');
const { VaspDirectoryModule, VaspDirectoryService } = require('./src/vasp-directory');
const { FreezeCoordinationModule, FreezeCoordinationService } = require('./src/freeze-coordination');
const { NotificationModule, NotificationService } = require('./src/notification');

module.exports = {
  // Auth / signing
  SumsubAuthModule,
  SumsubAuthService,
  FireblocksAuthModule,
  FireblocksAuthService,
  // Infra
  DatabaseModule,
  DatabaseService,
  // Business capabilities
  ApplicantModule,
  ApplicantService,
  TravelRuleModule,
  TravelRuleService,
  WalletAddressModule,
  WalletAddressService,
  CounterpartyProfileModule,
  CounterpartyProfileService,
  VaspDirectoryModule,
  VaspDirectoryService,
  FreezeCoordinationModule,
  FreezeCoordinationService,
  NotificationModule,
  NotificationService,
};
