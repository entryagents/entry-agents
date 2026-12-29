type Action = "checkout" | "preference";
type Ticket = Readonly<{ action: Action; accountId: string }>;

/** UI-only async completion guard. A response cannot act after account switch
 * or unmount, and an old request cannot clear a newer request's lock. */
export class BillingActionScope {
  private accountId: string | undefined;
  private lifetime: object | undefined;
  private pending = new Map<Action, Ticket>();

  activate(accountId: string | undefined) {
    const lifetime = {};
    this.lifetime = lifetime;
    this.accountId = accountId;
    this.pending.clear();
    return () => {
      if (this.lifetime !== lifetime) return;
      this.lifetime = undefined;
      this.accountId = undefined;
      this.pending.clear();
    };
  }

  begin(action: Action, accountId: string | undefined): Ticket | undefined {
    if (
      !this.lifetime ||
      !accountId ||
      accountId !== this.accountId ||
      this.pending.has(action)
    )
      return;
    const ticket = { action, accountId };
    this.pending.set(action, ticket);
    return ticket;
  }

  isCurrent(ticket: Ticket): boolean {
    return (
      this.accountId === ticket.accountId &&
      this.pending.get(ticket.action) === ticket
    );
  }

  finish(ticket: Ticket): boolean {
    if (!this.isCurrent(ticket)) return false;
    this.pending.delete(ticket.action);
    return true;
  }
}
