package dev.example.trails;

import java.util.List;
import java.util.Optional;
import org.springframework.data.jpa.repository.EntityGraph;
import org.springframework.data.repository.Repository;

interface TrailRepository extends Repository<Trail, Long> {
  @EntityGraph(attributePaths = "region")
  List<Trail> findFirst30ByOrderById();

  Optional<Trail> findById(Long id);

  List<Trail> findByUserEmailOrderById(String email);
}
