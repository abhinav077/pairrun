"""The same data every time: 8 teams, 200 projects with 10 tasks each, and one demo user."""

from django.contrib.auth import get_user_model
from django.core.management.base import BaseCommand
from django.db import transaction

from tasks.models import Project, Task, Team


class Command(BaseCommand):
    help = "Fills the database with demo data."

    @transaction.atomic
    def handle(self, *args, **options):
        users = get_user_model().objects
        users.all().delete()
        Team.objects.all().delete()
        # The demo login the flows use (login.setup.ts). It opens only this example's own data.
        demo = users.create_user("demo", password="tasks-demo-password")
        teams = Team.objects.bulk_create(Team(name=f"Team {n}") for n in range(1, 9))
        projects = Project.objects.bulk_create(
            Project(name=f"Project {n}", team=teams[n % 8]) for n in range(1, 201)
        )
        Task.objects.bulk_create(
            Task(
                title=f"Task {n} of {project.name}",
                done=n % 3 == 0,
                project=project,
                owner=demo if n == 1 and project.id <= projects[4].id else None,
            )
            for project in projects
            for n in range(1, 11)
        )
        self.stdout.write("Seeded 200 projects.")
