/** Sends a short plain-text message to one address chosen by the operator, such as a private ntfy topic. */
export class AlertSender {
  readonly #url: string;

  constructor(url: string) {
    this.#url = url;
  }

  async send(text: string, urgent: boolean): Promise<void> {
    let res: Response;
    try {
      res = await fetch(this.#url, {
        method: 'POST',
        body: text,
        headers: { 'content-type': 'text/plain; charset=utf-8', title: 'SOLVEN', priority: urgent ? 'high' : 'default' },
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      // The address can be a secret in itself, so it is never repeated in an error.
      throw new Error('The alert address could not be reached.');
    }
    await res.body?.cancel();
    if (!res.ok) throw new Error(`The alert address answered ${res.status}.`);
  }
}

/** Names, amounts and reasons stay inside SOLVEN: this passes through someone else's service. */
export function alertText(count: number, critical: number): string {
  const things = count === 1 ? 'One thing needs' : `${count} things need`;
  return `${things} your attention${critical ? (critical === count ? ', urgently' : `, ${critical} of them urgently`) : ''}. Open SOLVEN to see what.`;
}
