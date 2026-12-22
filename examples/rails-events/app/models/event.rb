class Event < ApplicationRecord
  belongs_to :venue
  belongs_to :user, optional: true
  has_many :talks, -> { order(:id) }
end
