export class ProviderError extends Error {}

export interface PaymentRequest {
  /** Our unique id for this attempt (a UUID). The provider echoes it back when we ask for status. */
  reference: string;
  amount: number;
  currency: string;
  /** International format without +, for example 256772123456. */
  phone: string;
  /** Our payment id, returned by the provider so we can match payments to orders. */
  externalId: string;
  message: string;
}

export interface PaymentStatus {
  state: 'pending' | 'succeeded' | 'failed';
  amount: number | null;
  currency: string | null;
  externalId: string | null;
  raw: unknown;
}

export interface PaymentProvider {
  readonly name: string;
  requestPayment(req: PaymentRequest): Promise<void>;
  getStatus(reference: string): Promise<PaymentStatus>;
}
