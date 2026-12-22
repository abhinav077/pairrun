"""Plants for pairrun's CI (spec §13 M29), as the code changes a developer would make:

    python3 plant.py n-plus-one     # the list asks for each project's team on its own
    python3 plant.py slow-handler   # the list is ranked by a slow scoring loop

Run it on a branch, then commit: pairrun should name the changed lines.
"""

import sys
from pathlib import Path

FILE = Path(__file__).parent / "tasks" / "views.py"

PLANTS = {
    "n-plus-one": [
        (
            'Project.objects.select_related("team").order_by("id")[:30]\n',
            'Project.objects.order_by("id")[:30]\n',
        ),
    ],
    "slow-handler": [
        (
            "def project_list(request):\n",
            '''def score(name):
    """How well a name matches the reader's taste, one letter at a time."""
    total = 0
    for turn in range(30_000):
        total = (total * 31 + ord(name[turn % len(name)])) % 1_000_003
    return total


def project_list(request):
''',
        ),
        (
            '    return render(request, "projects.html", {"projects": rows})\n',
            """    for row in rows:
        row["score"] = score(row["name"])
    return render(request, "projects.html", {"projects": rows})
""",
        ),
    ],
}

names = sys.argv[1:]
if not names or any(name not in PLANTS for name in names):
    sys.exit(f"Usage: python3 plant.py <{'|'.join(PLANTS)}>...")
text = FILE.read_text()
for name in names:
    for find, replace in PLANTS[name]:
        if text.count(find) != 1:
            sys.exit(f"{name}: expected the text once in views.py: {find!r}")
        text = text.replace(find, replace)
FILE.write_text(text)
