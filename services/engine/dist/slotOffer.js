export function judgeProposedSlot(input) {
    if (input.patientStatedTime)
        return "patient-stated";
    if (input.heldByEngine && input.heldByEngine === input.startAt)
        return "offered";
    const offered = input.offered;
    if (!offered || !Array.isArray(offered.times) || offered.times.length === 0) {
        // Nothing was offered, so there is nothing to hold the model to; revalidation still guards
        // the grid, the clock and conflicts.
        return "offered";
    }
    const day = String(input.startAt ?? "").slice(0, 10);
    const hhmm = String(input.startAt ?? "").slice(11, 16);
    return offered.day === day && offered.times.includes(hhmm) ? "offered" : "invented";
}
