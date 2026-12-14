"""Work out what a cart costs, tax included."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Item:
    name: str
    price_cents: int
    count: int = 1


def cart_total(items: list[Item], tax_rate: float = 0.08) -> int:
    subtotal = sum(item.price_cents * item.count for item in items)
    return round(subtotal * (1 + tax_rate))


if __name__ == "__main__":
    order = [Item("Flat white", 420, 2), Item("Croissant", 350)]
    print(f"Total: ${cart_total(order) / 100:.2f}")
