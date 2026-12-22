package dev.example.trails;

import java.util.Optional;
import org.springframework.data.repository.Repository;

interface UserRepository extends Repository<User, Long> {
  Optional<User> findByEmail(String email);
}
