package dev.example.trails;

import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.Id;
import jakarta.persistence.JoinColumn;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.OneToMany;
import jakarta.persistence.OrderBy;
import jakarta.persistence.Table;
import java.util.List;

@Entity
@Table(name = "trails")
public class Trail {
  @Id private Long id;
  private String name;

  @ManyToOne(fetch = FetchType.LAZY)
  private Region region;

  @ManyToOne(fetch = FetchType.LAZY)
  private User user;

  @OneToMany
  @JoinColumn(name = "trail_id")
  @OrderBy("id")
  private List<Stop> stops;

  protected Trail() {}

  public Long getId() {
    return id;
  }

  public String getName() {
    return name;
  }

  public Region getRegion() {
    return region;
  }

  public List<Stop> getStops() {
    return stops;
  }
}
