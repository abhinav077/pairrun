package dev.example.trails;

import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "stops")
public class Stop {
  @Id private Long id;
  private String name;

  protected Stop() {}

  public String getName() {
    return name;
  }
}
