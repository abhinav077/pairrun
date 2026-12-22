from django.conf import settings
from django.db import models


class Team(models.Model):
    name = models.CharField(max_length=80)


class Project(models.Model):
    name = models.CharField(max_length=80)
    team = models.ForeignKey(Team, on_delete=models.CASCADE)


class Task(models.Model):
    title = models.CharField(max_length=120)
    done = models.BooleanField(default=False)
    project = models.ForeignKey(Project, on_delete=models.CASCADE, related_name="tasks")
    owner = models.ForeignKey(settings.AUTH_USER_MODEL, null=True, on_delete=models.SET_NULL)
