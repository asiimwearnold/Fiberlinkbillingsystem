import { ApiError } from '../shared/api';

const MESSAGES: Record<string, string> = {
  invalid_phone: 'Enter a valid mobile number, for example 0772 123 456.',
  invalid_location: 'Tell us where the installation is needed.',
  invalid_code: 'That code is wrong or has expired. Check the SMS and try again.',
  too_many_requests: 'Too many tries. Please wait a few minutes and try again.',
  sms_limit_reached: 'Codes are temporarily unavailable. Please try again later.',
  free_limit_reached: 'You have already used this free plan.',
  payments_unavailable: 'Mobile money payments are not available right now.',
  payment_request_failed: 'We could not send the payment request. Please try again.',
  voucher_used: 'This voucher has already been used.',
  voucher_not_unused: 'This voucher cannot be used.',
  not_found: 'That was not found. Check and try again.',
  plan_inactive: 'This plan is no longer available.',
  subscriber_account_required: 'Enter the subscriber account ID to buy this plan.',
  subscriber_plan_required: 'Choose a paid plan of 30 days or longer.',
  guest_paid_plan_required: 'Choose a paid plan.',
  account_mismatch: 'Sign in with the phone number linked to this subscriber account.',
  payment_needs_review: 'This payment is waiting for the operator to check it.',
  network: 'Could not connect. Check your internet and try again.',
};

/** Plain-language messages for customers (the server's wording is for developers). */
export function customerMessage(err: unknown): string {
  if (err instanceof ApiError) return MESSAGES[err.code] ?? 'Something went wrong. Please try again.';
  return 'Something went wrong. Please try again.';
}
