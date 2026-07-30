export class NeedsConnectError extends Error {
  constructor({ integration, pendingMessage, type }) {
    super(`needs_connect:${integration}`);
    this.name = 'NeedsConnectError';
    this.integration = integration;
    this.pendingMessage = pendingMessage;
    this.type = type || `${integration}_needs_connect`;
  }
  toDecision() {
    return { type: this.type, pendingMessage: this.pendingMessage };
  }
}
