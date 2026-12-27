import type { ConnectorDelivery } from "../engagement.js";
import { GmailDeliveryError, NOT_CONNECTED } from "./gmail-errors.js";
import { GMAIL_POSTAL_ADDRESS_NEEDED, GMAIL_SENDING_NOT_ALLOWED, gmailMarketingFooter, marketingLinkProblem } from "./gmail-rules.js";
import type { GmailContact, GmailSettings, GoogleSecretStore } from "./interfaces.js";
import type { GmailMailbox } from "./mime.js";
import { googlePermissionsIn } from "./permissions.js";
import { googleSigningKey } from "./signing.js";
import { checkGmailPublicUrl, unsubscribeLink } from "./unsubscribe.js";

/** One message as the guest will get it. Shown to the owner before they confirm a send. */
export interface GmailMessagePreview {
  from: GmailMailbox;
  to: GmailMailbox;
  subject: string;
  /** The text with the marketing footer already added. */
  text: string;
  unsubscribeUrl?: string;
}

/** A name that is unusable in a header is left out; the message still goes to the address. */
function usableName(name: string | undefined): string | undefined {
  const cleaned = name?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  return cleaned && cleaned.length <= 100 ? cleaned : undefined;
}

function mailbox(email: string, name: string | undefined): GmailMailbox {
  const usable = usableName(name);
  return { email, ...(usable ? { name: usable } : {}) };
}

/** Writes the message for one guest, or says why it cannot be written. */
export async function composeGmailMessage(input: {
  settings: GmailSettings;
  secrets: GoogleSecretStore;
  contact: GmailContact | undefined;
  delivery: ConnectorDelivery;
  recipients: number;
}): Promise<GmailMessagePreview> {
  const { settings, delivery } = input;
  if (!settings.connection?.email) throw new GmailDeliveryError(NOT_CONNECTED);
  if (!googlePermissionsIn(settings.connection.scopes).send_mail) throw new GmailDeliveryError(GMAIL_SENDING_NOT_ALLOWED);
  const email = input.contact?.email?.trim();
  if (!email) throw new GmailDeliveryError("This guest has no email address, so nothing was sent.");
  const { subject, text } = delivery.content;
  if (typeof subject !== "string" || typeof text !== "string") {
    throw new GmailDeliveryError("The message needs a subject and text.");
  }
  const message = { from: mailbox(settings.connection.email, settings.sender_name), to: mailbox(email, input.contact?.name), subject };
  if (delivery.purpose !== "marketing") return { ...message, text };
  if (!settings.postal_address?.trim()) throw new GmailDeliveryError(GMAIL_POSTAL_ADDRESS_NEEDED);
  const noLink = marketingLinkProblem(settings, input.recipients);
  if (noLink) throw new GmailDeliveryError(noLink);
  const link = checkGmailPublicUrl(settings.public_url).ok
    ? unsubscribeLink(settings.public_url ?? "", await googleSigningKey(input.secrets), delivery.member.member_id)
    : undefined;
  const footer = gmailMarketingFooter({ senderName: message.from.name, postalAddress: settings.postal_address, unsubscribeUrl: link });
  return { ...message, text: `${text.replace(/\s+$/, "")}\n${footer}`, ...(link ? { unsubscribeUrl: link } : {}) };
}
