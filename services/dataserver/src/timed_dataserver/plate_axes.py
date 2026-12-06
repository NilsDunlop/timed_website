"""Physical plate-axis conventions shared by dataset readers."""

MAX_GENERIC_PLATE_AXIS = 4096
MAX_GENERIC_PLATE_CELLS = 65_536


def plate_row_name(number: int) -> str:
    """Format a one-based row number as a plate label (A, B, …, Z, AA)."""
    result = ""
    while number > 0:
        number, remainder = divmod(number - 1, 26)
        result = chr(ord("A") + remainder) + result
    return result
