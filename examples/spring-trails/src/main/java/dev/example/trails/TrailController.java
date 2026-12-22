package dev.example.trails;

import java.security.Principal;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Controller;
import org.springframework.ui.Model;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.server.ResponseStatusException;

@Controller
class TrailController {
  private final TrailRepository trails;

  TrailController(TrailRepository trails) {
    this.trails = trails;
  }

  @GetMapping("/")
  String index(Model model) {
    model.addAttribute("trails", trails.findFirst30ByOrderById());
    return "trails/index";
  }

  @GetMapping("/trails/{id}")
  String show(@PathVariable Long id, Model model) {
    var trail = trails.findById(id);
    model.addAttribute("trail", trail.orElseThrow(TrailController::notFound));
    return "trails/show";
  }

  @GetMapping("/my/trails")
  String mine(Principal principal, Model model) {
    model.addAttribute("trails", trails.findByUserEmailOrderById(principal.getName()));
    return "trails/mine";
  }

  @GetMapping("/login")
  String login() {
    return "login";
  }

  private static ResponseStatusException notFound() {
    return new ResponseStatusException(HttpStatus.NOT_FOUND);
  }
}
