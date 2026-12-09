# Checkout 2.0

The new checkout is **one page**. Wallets come first, and nobody needs an account.

## What changed

- [x] Cart, address and payment on one page
- [x] Apple Pay and Google Pay at the top
- [ ] Saved cards (next release)

| Step | Before | After |
| --- | ---: | ---: |
| Pages | 4 | 1 |
| Fields | 19 | 7 |
| Seconds to pay | 96 | 31 |

> "I ordered before my train came." - a tester

```ts
const total = items.reduce((sum, item) => sum + item.price * item.count, 0);
```

Read the [brief](https://example.com/brief) for the numbers behind this.
