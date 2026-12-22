from django.contrib.auth.views import LoginView
from django.http import HttpResponse
from django.urls import path

from tasks import views

urlpatterns = [
    path("healthz", lambda request: HttpResponse("ok", content_type="text/plain")),
    path("", views.project_list),
    path("projects/<int:project_id>", views.project_detail),
    path("mine", views.my_tasks),
    path("login", LoginView.as_view(template_name="login.html")),
]
