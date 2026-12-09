"""Small shuffle steps around the character, plus the periodic chat ping.

GTA/SAMP rotation is counter-clockwise from north: 0 faces +Y (north),
90 faces -X (west). The forward vector is (-sin θ, cos θ); everything else is
an offset from it, so the step always follows the character's own heading
instead of world axes.
"""
import math

DIRECTIONS = ("вперёд", "назад", "влево", "вправо")
# Degrees added to the heading for each direction.
OFFSETS = {"вперёд": 0.0, "назад": 180.0, "влево": 90.0, "вправо": -90.0}
PING_TEXT = "!"


def step_target(position, rotation, direction, distance):
    """Where one shuffle step lands, or None when the input is unusable."""
    if direction not in OFFSETS:
        return None
    if not isinstance(position, (list, tuple)) or len(position) != 3:
        return None
    if type(distance) not in (int, float) or not math.isfinite(distance) or not 0 < distance <= 50:
        return None
    try:
        x, y, z = (float(value) for value in position)
        heading = float(rotation)
    except (TypeError, ValueError):
        return None
    if not all(math.isfinite(value) for value in (x, y, z, heading)):
        return None
    angle = math.radians(heading + OFFSETS[direction])
    forward_x, forward_y = -math.sin(angle), math.cos(angle)
    target = (x + forward_x * distance, y + forward_y * distance, z)
    if not all(math.isfinite(value) for value in target):
        return None
    return target


def normalize_rotation(value, fallback=0.0):
    """Heading in [0, 360); a malformed value gives the fallback."""
    try:
        heading = float(value)
    except (TypeError, ValueError):
        return float(fallback) % 360.0
    if not math.isfinite(heading):
        return float(fallback) % 360.0
    return heading % 360.0
