import { DomainError } from "../domain/errors.js";
import { isCalendarDate, startTimesOn, type Slot } from "../domain/time.js";
import { traced } from "../observability/tracing.js";
import type { Repository, Schedule } from "../repository.js";

export class AvailabilityService {
  constructor(
    private readonly repo: Repository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async schedule(query: { dealershipId: string; date: string }): Promise<Schedule> {
    if (!isCalendarDate(query.date)) {
      throw new DomainError("INVALID_REQUEST", "date must be a real date as YYYY-MM-DD");
    }
    const dealership = await this.repo.dealership(query.dealershipId);
    if (!dealership) throw new DomainError("NOT_FOUND", "Unknown dealership");
    return { ...dealership, ...(await this.repo.schedule(query.dealershipId, query.date)) };
  }

  /** Bookable start times on a date in the dealership's timezone. Advisory: booking re-checks. */
  async openSlots(query: {
    dealershipId: string;
    serviceTypeId: string;
    date: string;
    /** When given, each slot also says whether this vehicle is already booked then. */
    vehicleId?: string;
  }): Promise<(Slot & { vehicleBusy?: boolean })[]> {
    if (!isCalendarDate(query.date)) {
      throw new DomainError("INVALID_REQUEST", "date must be a real date as YYYY-MM-DD");
    }
    const dealership = await this.repo.dealership(query.dealershipId);
    if (!dealership) throw new DomainError("NOT_FOUND", "Unknown dealership");
    const serviceType = await this.repo.serviceType(query.serviceTypeId);
    if (!serviceType) throw new DomainError("NOT_FOUND", "Unknown service type");

    const now = this.now();
    const candidates = startTimesOn(query.date, dealership, serviceType.durationMinutes)
      .filter((slot) => slot.start > now);
    if (!candidates.length) return [];
    return traced("availability.query", () =>
      this.repo.openSlots(query.dealershipId, serviceType.skillId, candidates, query.vehicleId),
    );
  }
}
