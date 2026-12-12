// Synthetic identities only. Replace this host with an explicit, revocable account
// binding when integrating. Never accept identities from page or share parameters.
let active
let generation = 0

export function revoke() {
  generation += 1
  active = undefined
}

export function activate(book) {
  revoke()
  if (book === 'sample-a' || book === 'sample-b') active = Object.freeze({ book, generation })
}

export function identity() { return active }
