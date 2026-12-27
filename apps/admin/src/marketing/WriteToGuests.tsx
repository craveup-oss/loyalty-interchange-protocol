import { useState, type ReactNode } from "react";
import { Copy, Mail } from "lucide-react";
import type { GuestOverview } from "../guests/guest-overview.js";
import type { AttentionKind } from "../home/home-summary.js";
import { isAddress, mailtoFor, suggestedMessage, type Message, type OutreachGroup } from "./outreach.js";

const why: Record<AttentionKind, string> = {
  "one-away": "One more visit and they earn a reward. A reminder is usually enough.",
  quiet: "They used to come often and stopped. A hello or a small gift could bring them back.",
  "reward-ready": "They earned something and have not used it. Remind them it is there."
};

function permission({ email, marketingConsent }: GuestOverview, canEmail: boolean): string {
  if (canEmail) return "OK to email";
  if (!email) return "No email";
  if (!isAddress(email)) return "Email looks wrong";
  if (marketingConsent === undefined) return "No permission on record";
  return marketingConsent ? "Address opted out" : "No permission";
}

export function WriteToGuests({ group, restaurant, onOpenGuest, children }: {
  group: OutreachGroup;
  restaurant: string;
  onOpenGuest: (memberId: string) => void;
  children?: ReactNode;
}) {
  const [edited, setMessage] = useState<Message>();
  // Follows the group until the owner writes their own words.
  const message = edited ?? suggestedMessage(group, restaurant);
  const [copied, setCopied] = useState("");
  const { guests, reachable, emails } = group;
  const link = mailtoFor(emails, message);
  const addresses = `${emails.length} ${emails.length === 1 ? "email" : "emails"}`;

  async function copy(text: string, done: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(done);
    } catch {
      setCopied("Could not copy. Select the text and copy it yourself.");
    }
  }

  return (
    <div className="home-grid marketing-write">
      <div className="marketing-side">
        <section aria-labelledby="who" className="home-card">
          <h2 id="who">Who</h2>
          <p className="home-note">{why[group.kind]}</p>
          <ul className="marketing-people">
            {guests.map((guest) => {
              const canEmail = reachable.includes(guest);
              return (
                <li key={guest.member.member.member_id}>
                  <span><button onClick={() => onOpenGuest(guest.member.member.member_id)} type="button">{guest.name}</button><span>{guest.attention?.reason}</span></span>
                  <em className={`home-tag ${canEmail ? "reward-ready" : "off"}`}>{permission(guest, canEmail)}</em>
                </li>
              );
            })}
          </ul>
          {reachable.length > 0 ? <p className="home-note">If someone asks you to stop, open their name and press Stop marketing.</p> : null}
          {reachable.length < guests.length ? <p className="home-note">Guests without permission are left out of the email. You can still say hello when they visit.</p> : null}
        </section>
        {children}
      </div>
      <section aria-labelledby="say" className="home-card">
        <h2 id="say">What to say</h2>
        <p className="home-note">Change anything you like. Nothing is sent from this page.</p>
        <label className="marketing-field">Subject<input onChange={(event) => setMessage({ ...message, subject: event.target.value })} value={message.subject} /></label>
        <label className="marketing-field">Message<textarea onChange={(event) => setMessage({ ...message, body: event.target.value })} rows={10} value={message.body} /></label>
        <div className="marketing-actions">
          {link ? <a className="home-primary" href={link}><Mail aria-hidden="true" size={16} />Open in my email</a> : null}
          {emails.length > 0 ? <button className="home-secondary" onClick={() => void copy(emails.join(", "), `${addresses} copied. Paste into Bcc so guests do not see each other.`)} type="button"><Copy aria-hidden="true" size={16} />Copy {addresses}</button> : null}
          <button className="home-secondary" onClick={() => void copy(message.body, "Message copied.")} type="button"><Copy aria-hidden="true" size={16} />Copy message</button>
        </div>
        <p className="home-note" role="status">{copied || (emails.length > 0
          ? `${link ? "" : "This email is too long to open from here, so copy the addresses and the message instead. "}Marketing emails in the US must include your street address. Add it before you send.`
          : "Nobody here has agreed to emails, so there is no one to send this to yet.")}</p>
      </section>
    </div>
  );
}
