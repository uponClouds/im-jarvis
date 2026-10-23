export type WorkerEvent =
  | { event: 'ready'; id: string }
  | {
      event: 'active' | 'takeover';
      id: string;
      at: number;
      expiresAt: number;
      sendAccepted: boolean;
    }
  | {
      event: 'standby';
      id: string;
      at: number;
      observedHolder: string;
      sendAccepted: boolean;
    };
