class OrderExecutionService {
  constructor() {
    this.marketService = new MarketOrderService();
    this.pendingService = new PendingOrderService();
    this.validationService = new OrderValidationService();
  }

  async execute(formData) {
    const validated = await this.validationService.validate(formData);

    switch (validated.executionType) {
      case "market":
        return this.marketService.execute(validated);

      case "limit":
      case "stop":
      case "stop-limit":
        return this.pendingService.create(validated);

      default:
        throw new CustomError("Unsupported execution type!", 400);
    }
  }
}

module.exports = new OrderExecutionService();
