package dev.example.trails;

import jakarta.persistence.Entity;
import jakarta.persistence.Id;
import jakarta.persistence.Table;

@Entity
@Table(name = "regions")
public class Region {
  @Id private Long id;
  private String name;

  protected Region() {}

  public String getName() {
    return name;
  }
}
