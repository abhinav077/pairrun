class CreateEvents < ActiveRecord::Migration[8.1]
  def change
    create_table :users do |t|
      t.string :email, null: false, index: { unique: true }
      t.string :password_digest, null: false
    end

    create_table :venues do |t|
      t.string :name, null: false
    end

    create_table :events do |t|
      t.string :name, null: false
      t.references :venue, null: false, foreign_key: true
      t.references :user, foreign_key: true
    end

    create_table :talks do |t|
      t.references :event, null: false, foreign_key: true
      t.string :title, null: false
    end
  end
end
