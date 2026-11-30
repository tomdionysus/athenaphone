# AthenaPhone principles and laws

These principles and laws govern every part of AthenaPhone: the SIP stack,
the services that join it to Android, and the UI. They are constraints on
design and implementation, not aspirations.

The four scheduling laws and five self-healing disciplines keep the numbers
and order the group's projects cite them by, so "law 2" or "discipline 5"
means the same thing here as anywhere else. A change that touches
registration, call setup, retry or recovery says which law it serves and
which discipline it follows.

## The principle behind the laws

AthenaPhone is built for the person holding the phone. A call they are
making or taking is never kept waiting on the app's own work: history,
diagnostics and housekeeping give way to it, and what the screen says about
registration or a call is never a guess.

It is built to an elite standard of engineering practice. It recovers by
itself from a lost network, a server restart or the system killing it,
without the user's hand. It proves what it claims: compatibility is shown
against real servers, not assumed, and "online" means a REGISTER that got a
200. It is bounded in every resource and every wait: every parser of what a
server sends, every buffer and every timer.

## Conceptual principles

### AthenaPhone is a softphone

It registers with SIP servers and makes and takes calls through them, to the
standards. It is not a PBX, a messaging platform or a client for one
vendor's server. A feature outside that is added only by the maintainer's
decision.

### Standards first, any server

The phone speaks the RFCs, not one server's dialect. Anything that works
only against AthenaSIP, or only against Asterisk, is a defect. Where a
standard leaves a choice, the phone takes the one that interoperates most
widely.

### The server is the authority; the phone shows it

Registration state, a call's state and why it ended come from what the
server said. The phone never reports itself registered on hope, and never
shows a call as connected before media is.

### Work is bounded and event-driven

Socket events, SIP responses, timers with deadlines and Android's callbacks
wake work. No polling where an event exists, no fixed-interval retry, no
unbounded queue or buffer. Failure is shown, with the reason, rather than
becoming an indefinite spinner.

## The classes of work

- **Control** is registration, call signalling (INVITE, CANCEL, BYE, ACK),
  cancellation and shutdown. It must stay answerable whatever else is
  happening, because a call that cannot be hung up is the worst failure a
  phone has.
- **The user** is the person on a call or using the app: ringing, answering,
  audio both ways, the in-call controls, dialling.
- **A loader** is durable work that must finish but need not finish first:
  writing call history, saving contacts and settings.
- **Speculative** work is what nobody is waiting for: the SIP trace, media
  statistics, diagnostics.

```text
control > user >> loader > speculative
```

## Scheduling laws

1. **Thou Shalt Not Make Control Wait.** Registration and call signalling
   never queue behind media setup, storage, the trace or the UI. Hanging up
   always works, at once, in every state.
2. **Thou Shalt Not Make The User Wait. And no call may be allowed to make
   another call wait.** Ringing, answering and audio come before everything
   but control. Nothing the app does for itself delays a ring or an answer,
   and one call's trouble (a slow ICE, a failed re-INVITE) never blocks
   another call or the controls.
3. **Thou Shalt Not Make The Loader Wait, Unless It Would Make The User
   Wait.** History and settings are written promptly, but never on the path
   of a ring, an answer or a hang-up.
4. **Thou Shalt Not Shoot Thyself In The Foot.** Nothing may leave the app in
   a state it cannot recover from on its own: registered nowhere while
   showing online, a call it cannot end, a service that restarts without
   registering, an account that can no longer be edited. Its test: *if this
   goes wrong on a phone in someone's pocket, does it come back without
   them?* It vetoes the three above.

## Self-healing disciplines

1. **Re-derive, don't assert.** When the network changes or the app
   restarts, find out the registration state by registering, not by trusting
   what was last shown.
2. **One work-item policy.** Every retry (registration, reconnection) has
   backoff, a budget, a visible state and a user action. No retry at a fixed
   interval, and no wait without a deadline.
3. **Recover by resolving.** An inconsistency with a clear resolution (a
   stale call after a restart, a session the server has forgotten) is
   resolved and logged once, not thrown.
4. **Compact history out of the hot path.** Call history and the trace are
   bounded, and their size never slows a call.
5. **A bound smaller than one unit of its own work is not a bound.** A
   message buffer holds at least one whole SIP message; a limit that cannot
   admit one is an error, not a silent drop.

## Review gates

- Can registration, a hang-up or a CANCEL wait behind media, storage or the
  UI? (Law 1.)
- Can anything the app does for itself delay a ring, an answer or audio? Can
  one call block another? (Law 2.)
- If this fails on a phone nobody is watching, does the app come back
  registered on its own? (Law 4.)
- Is any retry, buffer, timer or queue unbounded, or bounded below one unit
  of its own work? (Disciplines 2 and 5.)
- Does this work only against one server? (Standards first.)
