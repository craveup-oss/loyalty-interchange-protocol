import { DeliveryStopped } from "../engagement-recheck.js";
import { GoogleConnectorError } from "./interfaces.js";

/**
 * Thrown for a delivery that did not go out. The text ends up in the stored
 * delivery record, so it is a fixed sentence for the owner: it never holds a
 * guest's name or address, or anything Google or the storage said.
 */
export class GmailDeliveryError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "GmailDeliveryError";
  }
}

export const GMAIL_NEEDS_A_LOOK =
  "Google may or may not have sent this message. Look in the Sent folder of the connected mail account before sending it again.";
export const NOT_CONNECTED = "No mail account is connected. Connect one in Settings, then send again.";
export const CONNECTION_CHANGED =
  "The mail account was disconnected or changed while this message was waiting, so it was not sent. Check the connection in Settings.";
export const ADDRESS_CHANGED =
  "The guest's email address changed while this message was waiting, so it was not sent. It will be tried again with the new address.";
export const UNREACHABLE = "Google could not be reached. The message was not sent and will be tried again.";
export const SLOW_DOWN = "Google asked OpenRegulars to slow down. The message was not sent and will be tried again.";
export const REFUSED =
  "Google refused to send from the connected account. The message was not sent. Check that the account is allowed to send mail.";
export const NOT_ACCEPTED = "Google did not accept this message, so it was not sent. Check the guest's email address and the text.";
export const LIMIT_REACHED =
  "The daily sending limit is reached, so this message was not sent to this guest. It will not go out later by itself. " +
  "When you send it again, choose only the guests who have not had it.";
const OWN_RECORDS =
  "OpenRegulars could not read or save its own records just now, so this message was not sent. It will be tried again.";

/** What may leave the adapter. Anything unexpected is logged here and replaced by a fixed sentence. */
export function deliveryFailure(error: unknown): Error {
  if (error instanceof GmailDeliveryError || error instanceof DeliveryStopped) return error;
  // These messages are already fixed sentences for the owner.
  if (error instanceof GoogleConnectorError) return new GmailDeliveryError(error.message);
  console.error(`[lip] Gmail delivery failed: ${error instanceof Error ? error.message : String(error)}`);
  return new GmailDeliveryError(OWN_RECORDS);
}
