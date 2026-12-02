# Security Specification — Ethio Connect

## 1. Data Invariants
1. **Identity Integrity**: Every user-created `orders`, `supplierInterests`, and `businessRequests` document must set `userId == request.auth.uid`, and `request.auth.token.email_verified == true` is required for all writes.
2. **PII Isolation**: User emails, phones, and cities live in `/users/{userId}/private/{docId}`, readable and writable only by the owning user (`userId == request.auth.uid`) or a verified admin.
3. **Catalog Authority**: Only verified admins (`yab112emu@gmail.com` with `email_verified == true` or `/admins/{uid}`) may create, update, or delete `/products/{productId}`.
4. **Master Gate on Subcollections**: `/orders/{orderId}/items/{itemId}` validates ownership against the parent `/orders/{orderId}` via `get()`, and enforces `existsAfter(...)` on the parent order for atomic batch creation.
5. **Terminal State Locking**: Orders in `completed` or `cancelled` status cannot be modified by non-admins.
6. **Admin Protection**: Users cannot create or modify `/admins/{uid}` documents or inject `role`/`isAdmin` shadow fields.
7. **Temporal Integrity**: All `createdAt` and `updatedAt` fields must strictly equal `request.time`.

## 2. The "Dirty Dozen" Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated write to `/products/p1` (`create`).
2. Non-admin authenticated user creating `/products/p1`.
3. Non-owner reading `/users/otherUid/private/contact` (`get`).
4. User creating `/orders/o1` with `userId: "someone_else"` (Identity Spoofing).
5. User creating `/orders/o1` with `status: "completed"` (State Shortcutting).
6. User creating `/orders/o1` with shadow field `isVerified: true` (Shadow Update/Create).
7. User updating `/orders/o1` to mutate `totalEtb` or `createdAt` (Immortal Field tampering).
8. User creating `/orders/o1` with `businessName` exceeding 120 chars or invalid doc ID `../bad` (Resource/ID Poisoning).
9. User updating `/orders/o1` after status is `completed` (Terminal State Locking).
10. Non-owner listing `/orders` without `userId == request.auth.uid` filter (Query Scraping).
11. Unverified-email user (`email_verified: false`) trying to write `/supplierInterests/s1` even with matching email (Email Spoofing).
12. Normal user attempting to write `/admins/{myUid}` to self-promote.
