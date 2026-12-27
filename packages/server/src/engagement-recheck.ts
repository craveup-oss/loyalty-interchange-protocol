import type { Member } from "@loyalty-interchange/protocol";
import type { LoyaltyEngine } from "@loyalty-interchange/reference";
import type { MessageDelivery, MessageJob } from "./engagement.js";
import { MEMBER_ERASED } from "./engagement-erasure.js";

export type DeliveryStopReason =
  | typeof MEMBER_ERASED
  | "member_not_found"
  | "marketing_consent_required"
  /** Another guest with the same address said no to marketing. */
  | "address_opted_out"
  /** Another guest in the same marketing job has this address and gets the copy. */
  | "address_already_in_job";

/**
 * Thrown by `recheck` when a message must not go to a guest any more. An
 * adapter lets it pass: the message job records the reason. It is not a failed
 * attempt.
 */
export class DeliveryStopped extends Error {
  public readonly reason: DeliveryStopReason;

  public constructor(reason: DeliveryStopReason) {
    super(reason);
    this.name = "DeliveryStopped";
    this.reason = reason;
  }
}

export function agreedToMarketing(member: Member | undefined): member is Member {
  return member !== undefined && member.status !== "closed" && member.attributes?.["marketing_consent"] === true;
}

/** The guest as they are now, if the message may go to them. Throws DeliveryStopped otherwise. */
export function currentRecipient(input: {
  engine: LoyaltyEngine;
  job: MessageJob;
  delivery: MessageDelivery;
  isForgotten: (memberId: string) => boolean;
  addressFor?: ((member: Member) => string | undefined) | undefined;
}): Member {
  const { engine, job, delivery, addressFor } = input;
  const memberId = delivery.member_id;
  if (input.isForgotten(memberId) || engine.isErased(memberId)) throw new DeliveryStopped(MEMBER_ERASED);
  const member = engine.member(memberId);
  if (!member) throw new DeliveryStopped("member_not_found");
  if (job.purpose !== "marketing") return member;
  if (!agreedToMarketing(member)) throw new DeliveryStopped("marketing_consent_required");
  const normalized = (candidate: Member | undefined): string | undefined =>
    candidate && addressFor?.(candidate)?.trim().toLowerCase();
  const address = normalized(member);
  if (!address) return member;
  if (engine.membersRefusingMarketing().some((candidate) => normalized(candidate) === address)) {
    throw new DeliveryStopped("address_opted_out");
  }
  const position = job.deliveries.findIndex(({ delivery_id }) => delivery_id === delivery.delivery_id);
  const covered = job.deliveries.some((other, index) =>
    index !== position &&
    other.status !== "skipped" &&
    // Whoever was tried first keeps the message. Otherwise it is the first in the list who can still get it.
    (other.attempts > 0 || (index < position && !engine.isErased(other.member_id))) &&
    normalized(engine.member(other.member_id)) === address
  );
  if (covered) throw new DeliveryStopped("address_already_in_job");
  return member;
}
