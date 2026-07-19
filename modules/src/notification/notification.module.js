'use strict';
const { NotificationService } = require('./notification.service');

class NotificationModule {
  /** @param {{host,port,user,pass,fromName?,fromAddress?,appBaseUrl,sdkTtlSecs?}} config */
  static forRoot(config) {
    return { service: new NotificationService(config) };
  }
}

module.exports = { NotificationModule };
