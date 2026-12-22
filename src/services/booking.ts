import { createHash } from "node:crypto";
import pg from "pg";
import { DomainError } from "../domain/errors.js";
import { isWithinOpeningHours, parseInstant, slotFrom } from "../domain/time.js";
import { traced } from "../observability/tracing.js";
import type { Appointment, Repository } from "../repository.js";

export interface BookingRequest {
  dealershipId: string;
  customerId: string;
  vehicleId: string;
  serviceTypeId: string;
  startTime: string;
}

export interface BookingResult {
  appointment: Appointment;
  /** True when an earlier request with the same Idempotency-Key already created it. */
  replayed: boolean;
}

export interface BookingOptions {
  now?: () => Date;
  maxAttempts?: number;
  /** Called each time another writer beats us to a resource. For metrics. */
  onConflict?: (code: string) => void;
}

/** 23505 unique, 23P01 exclusion, 40P01 deadlock: all mean "someone else got there first". */
const CONFLICT_CODES = new Set(["23505", "23P01", "40P01"]);
const LOCK_TIMEOUT = "55P03";

export class BookingService {
  private readonly now: () => Date;
  private readonly maxAttempts: number;
  private readonly onConflict: (code: string) => void;

  constructor(
    private readonly repo: Repository,
    options: BookingOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.maxAttempts = options.maxAttempts ?? 10;
    this.onConflict = options.onConflict ?? (() => {});
  }

  async book(request: BookingRequest, idempotencyKey: string | null = null): Promise<BookingResult> {
    const start = parseInstant(request.startTime);
    const requestHash = idempotencyKey === null ? null : hashRequest(request, start);

    // Before any other check: a retry must succeed even if the slot is now full or in the past.
    const earlier = await this.replay(idempotencyKey, requestHash);
    if (earlier) return earlier;

    const [dealership, serviceType, vehicle] = await Promise.all([
      this.repo.dealership(request.dealershipId),
      this.repo.serviceType(request.serviceTypeId),
      this.repo.vehicle(request.vehicleId),
    ]);
    if (!dealership) throw new DomainError("NOT_FOUND", "Unknown dealership");
    if (!serviceType) throw new DomainError("NOT_FOUND", "Unknown service type");
    // Same answer for "no such vehicle" and "not yours", so ids cannot be probed.
    if (vehicle?.customerId !== request.customerId) {
      throw new DomainError("NOT_FOUND", "Unknown vehicle for this customer");
    }
    if (start <= this.now()) throw new DomainError("START_IN_PAST", "startTime must be in the future");

    const slot = slotFrom(start, serviceType.durationMinutes);
    if (!isWithinOpeningHours(slot, dealership)) {
      throw new DomainError("OUTSIDE_OPENING_HOURS", "The whole service must fit within opening hours");
    }

    // The lock queues bookings per dealership. The constraints remain the guarantee, and the
    // retry covers writers the lock does not see (another dealership booking the same vehicle).
    for (let attempt = 1; attempt <= this.maxAttempts; attempt++) {
      try {
        return await traced("booking.transaction", () => this.repo.withDealershipLock(request.dealershipId, async (tx) => {
          const free = await tx.freeResources(request.dealershipId, serviceType.skillId, request.vehicleId, slot);
          if (free.vehicleBusy || !free.bayId || !free.technicianId) {
            // A twin request with our key may be what filled the slot.
            const twin = await this.replay(idempotencyKey, requestHash, tx);
            if (twin) return twin;
            if (free.vehicleBusy) {
              throw new DomainError("VEHICLE_ALREADY_BOOKED", "This vehicle already has an appointment at that time");
            }
            throw new DomainError("NO_CAPACITY", "No capacity for that time", {
              bayAvailable: free.bayId !== null,
              technicianAvailable: free.technicianId !== null,
            });
          }
          const appointment = await tx.insert({
            dealershipId: request.dealershipId,
            customerId: request.customerId,
            vehicleId: request.vehicleId,
            serviceTypeId: request.serviceTypeId,
            technicianId: free.technicianId,
            bayId: free.bayId,
            slot,
            idempotencyKey,
            requestHash,
          });
          return { appointment, replayed: false };
        }), { "booking.attempt": attempt, "dealership.id": request.dealershipId });
      } catch (error) {
        if (!(error instanceof pg.DatabaseError)) throw error;
        if (error.code === LOCK_TIMEOUT) break;
        if (!CONFLICT_CODES.has(error.code ?? "")) throw error;
        this.onConflict(error.code!);
      }
    }
    throw new DomainError("TOO_MUCH_CONTENTION", "Too many concurrent bookings, please retry");
  }

  async get(id: string): Promise<Appointment> {
    const appointment = await this.repo.byId(id);
    if (!appointment) throw new DomainError("NOT_FOUND", "Unknown appointment");
    return appointment;
  }

  async cancel(id: string): Promise<void> {
    if (await this.repo.cancel(id)) return;
    await this.get(id); // throws NOT_FOUND
    throw new DomainError("ALREADY_CANCELLED", "Appointment is already cancelled");
  }

  private async replay(
    key: string | null,
    requestHash: string | null,
    repo: Repository = this.repo,
  ): Promise<BookingResult | null> {
    if (key === null) return null;
    const existing = await repo.byIdempotencyKey(key);
    if (!existing) return null;
    const { requestHash: storedHash, ...appointment } = existing;
    if (storedHash !== requestHash) {
      throw new DomainError("IDEMPOTENCY_KEY_REUSED", "Idempotency-Key was used for a different request");
    }
    return { appointment, replayed: true };
  }
}

/** Hashes the meaning of the request, so "10:00+01:00" and "09:00Z" match. */
function hashRequest(r: BookingRequest, start: Date): string {
  const canonical = [r.dealershipId, r.customerId, r.vehicleId, r.serviceTypeId, start.toISOString()];
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}
