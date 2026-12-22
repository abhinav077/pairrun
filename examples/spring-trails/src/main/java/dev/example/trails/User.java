package dev.example.trails;

import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "users")
public class User {
  @Id private Long id;
  private String email;
  private String password;

  protected User() {}

  public String getEmail() {
    return email;
  }

  public String getPassword() {
    return password;
  }
}
