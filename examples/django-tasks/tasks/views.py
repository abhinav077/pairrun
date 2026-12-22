from django.contrib.auth.decorators import login_required
from django.shortcuts import get_object_or_404, render

from tasks.models import Project, Task


def project_list(request):
    projects = Project.objects.select_related("team").order_by("id")[:30]
    rows = [{"id": p.id, "name": p.name, "team": p.team.name} for p in projects]
    return render(request, "projects.html", {"projects": rows})


def project_detail(request, project_id):
    project = get_object_or_404(Project.objects.select_related("team"), pk=project_id)
    tasks = project.tasks.order_by("id")
    return render(request, "project.html", {"project": project, "tasks": tasks})


@login_required
def my_tasks(request):
    tasks = Task.objects.filter(owner=request.user).select_related("project").order_by("id")
    return render(request, "mine.html", {"tasks": tasks})
